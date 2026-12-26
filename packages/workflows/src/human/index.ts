/**
 * @cogitator-ai/workflows - Human-in-the-Loop module
 *
 * Enables human approvals in workflow execution.
 *
 * Features:
 * - Async approvals (can take days)
 * - Multiple types: approve/reject, multi-choice, free-form, rating
 * - Timeout with configurable actions (approve/reject/escalate/fail)
 * - Approval chains (manager → director → CEO)
 * - Delegation support
 * - Audit trail via checkpoint store
 */

export { InMemoryApprovalStore, FileApprovalStore, withDelegation } from './approval-store';
export {
  ApprovalAlreadyAnsweredError,
  WITHDRAWN,
  ESCALATED,
  DELEGATED,
  escalatedResponse,
  isDelegation,
  isUnanswered,
  submitOrExisting,
  withdrawnResponse,
} from './approval-outcomes';

export {
  ConsoleNotifier,
  WebhookNotifier,
  CompositeNotifier,
  slackNotifier,
  filteredNotifier,
  priorityRouter,
  nullNotifier,
} from './notifiers';

export {
  type HumanNodeContext,
  type HumanNodeResult,
  type NamedHumanNodeConfig,
  executeHumanNode,
  humanNode,
  approvalNode,
  choiceNode,
  inputNode,
  ratingNode,
  chainNode,
  managementChain,
} from './human-node';
