/**
 * Approval Store implementations
 *
 * Features:
 * - In-memory store for development/testing
 * - File-based store for persistence
 * - Response callbacks for async notifications
 * - TTL-based cleanup
 */

import type { ApprovalStore, ApprovalRequest, ApprovalResponse } from '@cogitator-ai/types';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { writeJsonAtomic, writeJsonExclusive } from '../json-file';
import {
  ApprovalAlreadyAnsweredError,
  DELEGATED,
  submitOrExisting,
  withdrawnResponse,
} from './approval-outcomes';

/**
 * In-memory approval store for development and testing
 */
export class InMemoryApprovalStore implements ApprovalStore {
  private requests = new Map<string, ApprovalRequest>();
  private responses = new Map<string, ApprovalResponse>();
  private callbacks = new Map<string, Set<(response: ApprovalResponse) => void>>();
  private ttl: number;
  private cleanupInterval?: ReturnType<typeof setInterval>;

  constructor(options: { ttl?: number; cleanupInterval?: number } = {}) {
    this.ttl = options.ttl ?? 7 * 24 * 60 * 60 * 1000;

    if (options.cleanupInterval) {
      this.cleanupInterval = setInterval(() => this.cleanup(), options.cleanupInterval);
      this.cleanupInterval.unref();
    }
  }

  async createRequest(request: ApprovalRequest): Promise<void> {
    this.requests.set(request.id, { ...request });
  }

  async getRequest(id: string): Promise<ApprovalRequest | null> {
    return this.requests.get(id) ?? null;
  }

  async getPendingRequests(workflowId?: string): Promise<ApprovalRequest[]> {
    const pending: ApprovalRequest[] = [];

    for (const request of this.requests.values()) {
      if (this.responses.has(request.id)) continue;

      if (workflowId && request.workflowId !== workflowId) continue;

      pending.push(request);
    }

    return pending;
  }

  async getPendingForAssignee(assignee: string): Promise<ApprovalRequest[]> {
    const pending: ApprovalRequest[] = [];

    for (const request of this.requests.values()) {
      if (this.responses.has(request.id)) continue;

      const isAssigned = request.assignee === assignee || request.assigneeGroup?.includes(assignee);

      if (isAssigned) {
        pending.push(request);
      }
    }

    return pending;
  }

  /** Records the answer; a request that already has one throws `ApprovalAlreadyAnsweredError`. */
  async submitResponse(response: ApprovalResponse): Promise<void> {
    const existing = this.responses.get(response.requestId);
    if (existing) throw new ApprovalAlreadyAnsweredError(response.requestId, existing);
    this.responses.set(response.requestId, { ...response });
    this.notify(response);
  }

  private notify(response: ApprovalResponse): void {
    const callbacks = this.callbacks.get(response.requestId);
    if (callbacks) {
      this.callbacks.delete(response.requestId);
      for (const callback of callbacks) {
        try {
          callback(response);
        } catch {}
      }
    }
  }

  async getResponse(requestId: string): Promise<ApprovalResponse | null> {
    return this.responses.get(requestId) ?? null;
  }

  /** Removes the request; anyone still waiting for its answer gets `withdrawnResponse`. */
  async deleteRequest(id: string): Promise<void> {
    const pending = this.requests.has(id) && !this.responses.has(id);
    this.requests.delete(id);
    this.responses.delete(id);
    if (pending) this.notify(withdrawnResponse(id));
    this.callbacks.delete(id);
  }

  onResponse(requestId: string, callback: (response: ApprovalResponse) => void): () => void {
    const existingResponse = this.responses.get(requestId);
    if (existingResponse) {
      queueMicrotask(() => callback(existingResponse));
      return () => {};
    }

    let callbacks = this.callbacks.get(requestId);
    if (!callbacks) {
      callbacks = new Set();
      this.callbacks.set(requestId, callbacks);
    }
    callbacks.add(callback);

    return () => {
      callbacks?.delete(callback);
      if (callbacks?.size === 0) {
        this.callbacks.delete(requestId);
      }
    };
  }

  /**
   * Clean up expired requests
   */
  private cleanup(): void {
    const now = Date.now();

    for (const [id, request] of this.requests) {
      if (now - request.createdAt > this.ttl) {
        void this.deleteRequest(id);
      }
    }
  }

  /**
   * Stop cleanup interval
   */
  dispose(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = undefined;
    }
  }

  /**
   * Get all requests (for debugging)
   */
  getAllRequests(): ApprovalRequest[] {
    return Array.from(this.requests.values());
  }

  /**
   * Get all responses (for debugging)
   */
  getAllResponses(): ApprovalResponse[] {
    return Array.from(this.responses.values());
  }

  /**
   * Clear all data
   */
  clear(): void {
    this.requests.clear();
    this.responses.clear();
    this.callbacks.clear();
  }
}

/**
 * File-based approval store for persistence across restarts
 */
export class FileApprovalStore implements ApprovalStore {
  private readonly directory: string;
  private callbacks = new Map<string, Set<(response: ApprovalResponse) => void>>();
  private watchInterval?: ReturnType<typeof setInterval>;
  private checking = false;

  constructor(options: { directory: string; pollInterval?: number }) {
    this.directory = options.directory;

    if (options.pollInterval) {
      this.watchInterval = setInterval(() => void this.checkForResponses(), options.pollInterval);
      this.watchInterval.unref();
    }
  }

  private sanitizeId(id: string): string {
    return Buffer.from(id).toString('base64url');
  }

  private getRequestPath(id: string): string {
    return path.join(this.directory, 'requests', `${this.sanitizeId(id)}.json`);
  }

  private getResponsePath(requestId: string): string {
    return path.join(this.directory, 'responses', `${this.sanitizeId(requestId)}.json`);
  }

  async createRequest(request: ApprovalRequest): Promise<void> {
    const filePath = this.getRequestPath(request.id);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await writeJsonAtomic(filePath, request);
  }

  async getRequest(id: string): Promise<ApprovalRequest | null> {
    try {
      const content = await fs.readFile(this.getRequestPath(id), 'utf-8');
      return JSON.parse(content) as ApprovalRequest;
    } catch (err: unknown) {
      if (isEnoent(err)) return null;
      throw err;
    }
  }

  async getPendingRequests(workflowId?: string): Promise<ApprovalRequest[]> {
    const requestsDir = path.join(this.directory, 'requests');
    const responsesDir = path.join(this.directory, 'responses');

    await fs.mkdir(requestsDir, { recursive: true });

    const pending: ApprovalRequest[] = [];

    let files: string[];
    try {
      files = await fs.readdir(requestsDir);
    } catch (err: unknown) {
      if (isEnoent(err)) return pending;
      throw err;
    }

    for (const file of files) {
      if (!file.endsWith('.json')) continue;

      const requestId = file.replace('.json', '');
      const responsePath = path.join(responsesDir, `${requestId}.json`);

      try {
        await fs.access(responsePath);
        continue;
      } catch (err: unknown) {
        if (!isEnoent(err)) throw err;
      }

      try {
        const content = await fs.readFile(path.join(requestsDir, file), 'utf-8');
        const request = JSON.parse(content) as ApprovalRequest;

        if (!workflowId || request.workflowId === workflowId) {
          pending.push(request);
        }
      } catch (err: unknown) {
        if (!isEnoent(err)) throw err;
      }
    }

    return pending;
  }

  async getPendingForAssignee(assignee: string): Promise<ApprovalRequest[]> {
    const allPending = await this.getPendingRequests();

    return allPending.filter(
      (request) => request.assignee === assignee || request.assigneeGroup?.includes(assignee)
    );
  }

  /**
   * Records the answer, creating its file exclusively so the first answer
   * wins across processes; a later one throws `ApprovalAlreadyAnsweredError`.
   */
  async submitResponse(response: ApprovalResponse): Promise<void> {
    const filePath = this.getResponsePath(response.requestId);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    try {
      await writeJsonExclusive(filePath, response);
    } catch (err: unknown) {
      if (!isEexist(err)) throw err;
      const existing = await this.getResponse(response.requestId);
      throw new ApprovalAlreadyAnsweredError(response.requestId, existing ?? undefined);
    }
    this.notify(response);
  }

  private notify(response: ApprovalResponse): void {
    const callbacks = this.callbacks.get(response.requestId);
    if (callbacks) {
      this.callbacks.delete(response.requestId);
      for (const callback of callbacks) {
        try {
          callback(response);
        } catch {}
      }
    }
  }

  async getResponse(requestId: string): Promise<ApprovalResponse | null> {
    try {
      const content = await fs.readFile(this.getResponsePath(requestId), 'utf-8');
      return JSON.parse(content) as ApprovalResponse;
    } catch (err: unknown) {
      if (isEnoent(err)) return null;
      throw err;
    }
  }

  /**
   * Removes the request. A request nobody answered yet gets `withdrawnResponse`
   * as its answer, which stays on disk so waiters in other processes see it.
   */
  async deleteRequest(id: string): Promise<void> {
    const pending = (await this.getRequest(id)) !== null && (await this.getResponse(id)) === null;

    try {
      await fs.unlink(this.getRequestPath(id));
    } catch (err: unknown) {
      if (!isEnoent(err)) throw err;
    }

    if (pending) {
      await submitOrExisting(this, withdrawnResponse(id));
    } else {
      try {
        await fs.unlink(this.getResponsePath(id));
      } catch (err: unknown) {
        if (!isEnoent(err)) throw err;
      }
    }

    this.callbacks.delete(id);
  }

  onResponse(requestId: string, callback: (response: ApprovalResponse) => void): () => void {
    const callbacks = this.callbacks.get(requestId) ?? new Set();
    this.callbacks.set(requestId, callbacks);
    callbacks.add(callback);
    void this.deliverStored(requestId);

    return () => {
      callbacks.delete(callback);
      if (callbacks.size === 0 && this.callbacks.get(requestId) === callbacks) {
        this.callbacks.delete(requestId);
      }
    };
  }

  /** Hands the answer on disk, if there is one, to whoever still waits for it */
  private async deliverStored(requestId: string): Promise<void> {
    try {
      const response = await this.getResponse(requestId);
      if (response) this.notify(response);
    } catch (error) {
      console.warn(`[FileApprovalStore] The answer to '${requestId}' could not be read:`, error);
    }
  }

  /**
   * Looks for answers other processes gave to the requests waited for here (called by poll
   * interval)
   */
  private async checkForResponses(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      await Promise.all([...this.callbacks.keys()].map((id) => this.deliverStored(id)));
    } finally {
      this.checking = false;
    }
  }

  /**
   * Stop polling
   */
  dispose(): void {
    if (this.watchInterval) {
      clearInterval(this.watchInterval);
      this.watchInterval = undefined;
    }
  }

  /**
   * Clean up expired requests
   */
  async cleanup(maxAge: number): Promise<number> {
    const now = Date.now();
    let deleted = 0;

    const requestsDir = path.join(this.directory, 'requests');

    let files: string[];
    try {
      files = await fs.readdir(requestsDir);
    } catch (err: unknown) {
      if (isEnoent(err)) return deleted;
      throw err;
    }

    for (const file of files) {
      if (!file.endsWith('.json')) continue;

      const filePath = path.join(requestsDir, file);

      try {
        const content = await fs.readFile(filePath, 'utf-8');
        const request = JSON.parse(content) as ApprovalRequest;

        if (now - request.createdAt > maxAge) {
          await this.deleteRequest(request.id);
          deleted++;
        }
      } catch (err: unknown) {
        if (!isEnoent(err)) throw err;
      }
    }

    return deleted;
  }
}

function isEnoent(err: unknown): boolean {
  return err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT';
}

function isEexist(err: unknown): boolean {
  return err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'EEXIST';
}

/**
 * The request a delegation opens for `delegate`. Its id comes from the request that was
 * delegated, so the node waiting for an answer finds it, also after a restart.
 */
export function delegatedRequest(
  request: ApprovalRequest,
  response: ApprovalResponse & { delegatedTo: string },
  epoch = 0
): ApprovalRequest {
  const delegate = createHash('sha256').update(response.delegatedTo).digest('hex').slice(0, 12);
  return {
    ...request,
    id: `${request.id}_dlg_${delegate}${epoch === 0 ? '' : `_${epoch}`}`,
    assignee: response.delegatedTo,
    assigneeGroup: undefined,
    createdAt: Date.now(),
    metadata: {
      ...request.metadata,
      originalRequestId: request.id,
      delegatedFrom: response.respondedBy,
      delegatedAt: response.respondedAt,
      delegationReason: response.delegationReason,
    },
  };
}

/**
 * Lets whoever is asked hand the request on: a response with `delegatedTo` closes it with
 * `DELEGATED` and opens one for the delegate, whose answer the waiting human node takes.
 */
export function withDelegation(
  store: ApprovalStore,
  options: {
    onDelegation?: (request: ApprovalRequest, from: string, to: string) => Promise<void>;
  } = {}
): ApprovalStore {
  return {
    createRequest: (request) => store.createRequest(request),
    getRequest: (id) => store.getRequest(id),
    getPendingRequests: (workflowId?) => store.getPendingRequests(workflowId),
    getPendingForAssignee: (assignee) => store.getPendingForAssignee(assignee),
    getResponse: (requestId) => store.getResponse(requestId),
    deleteRequest: (id) => store.deleteRequest(id),
    onResponse: (requestId, callback) => store.onResponse(requestId, callback),

    submitResponse: async (response: ApprovalResponse): Promise<void> => {
      if (response.delegatedTo) {
        const request = await store.getRequest(response.requestId);
        const answer = request && (await store.getResponse(request.id));
        if (answer) throw new ApprovalAlreadyAnsweredError(response.requestId, answer);

        if (request) {
          const opened = delegatedRequest(request, {
            ...response,
            delegatedTo: response.delegatedTo,
          });
          await store.createRequest(opened);

          const delegatedResponse: ApprovalResponse = {
            requestId: request.id,
            decision: DELEGATED,
            respondedBy: response.respondedBy,
            respondedAt: response.respondedAt,
            delegatedTo: response.delegatedTo,
            delegationReason: response.delegationReason,
          };
          try {
            await store.submitResponse(delegatedResponse);
          } catch (error) {
            const winner = error instanceof ApprovalAlreadyAnsweredError && error.existing;
            if (winner && winner.delegatedTo !== response.delegatedTo) {
              await store.deleteRequest(opened.id);
            }
            throw error;
          }

          await options.onDelegation?.(opened, response.respondedBy, response.delegatedTo);

          return;
        }
      }

      await store.submitResponse(response);
    },
  };
}
