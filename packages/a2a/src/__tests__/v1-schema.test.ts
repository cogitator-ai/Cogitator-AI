import { describe, it, expect } from 'vitest';
import { readAgentCard, readMessage, readTask } from '../v1/schema';

const message = (part: unknown) => ({ messageId: 'm', role: 'ROLE_USER', parts: [part] });
const readPart = (part: unknown) => readMessage(message(part)).parts[0];

describe('A2A 1.0 payloads as ProtoJSON allows them', () => {
  it('take proto field names, enum numbers and null for an absent field', () => {
    expect(
      readMessage({
        message_id: 'm',
        context_id: 'c',
        role: 1,
        parts: [{ text: 'hi', filename: null, media_type: 'text/plain' }],
        metadata: null,
        unknown: true,
      })
    ).toEqual({
      messageId: 'm',
      contextId: 'c',
      role: 'ROLE_USER',
      parts: [{ text: 'hi', mediaType: 'text/plain' }],
    });
    expect(readTask({ id: 't', contextId: 'c', status: { state: '2' } }).status.state).toBe(
      'TASK_STATE_WORKING'
    );
  });

  it.each([
    [{ text: '' }],
    [{ raw: 'aGk=' }],
    [{ url: 'https://files.example/a.pdf', filename: 'a.pdf' }],
    [{ data: { a: 1 }, metadata: { b: 2 } }],
    [{ data: null }],
  ])('keep the one content of the part %j', (part) => {
    expect(readPart(part)).toEqual(part);
  });

  it.each([
    ['_-8', '/+8='],
    ['aGk', 'aGk='],
    ['aA==', 'aA=='],
    ['', ''],
  ])('read the bytes %j as standard base64', (raw, standard) => {
    expect(readPart({ raw })).toEqual({ raw: standard });
  });

  it.each([
    [{}, 'a part needs one of text, raw, url or data'],
    [{ text: null }, 'a part needs one of text, raw, url or data'],
    [{ text: 'a', url: 'https://b.example' }, 'got text, url'],
    [{ raw: 'not base64!' }, 'must be base64'],
    ['hi', 'parts.0'],
    [null, 'parts.0'],
  ])('refuse the part %j', (part, reason) => {
    expect(() => readPart(part)).toThrow(reason);
  });

  it.each([
    [{ messageId: '', role: 1, parts: [{ text: 'a' }] }, 'messageId: is required'],
    [{ messageId: 'm', role: 0, parts: [{ text: 'a' }] }, 'must be ROLE_USER or ROLE_AGENT'],
    [{ messageId: 'm', role: 3, parts: [{ text: 'a' }] }, 'role'],
    [{ messageId: 'm', role: 1, parts: [] }, 'at least one part is required'],
    [[], '(root)'],
  ])('refuse the message %j', (value, reason) => {
    expect(() => readMessage(value)).toThrow(`Invalid A2A 1.0 message: `);
    expect(() => readMessage(value)).toThrow(reason);
  });
});

describe('the security schemes of an A2A 1.0 card', () => {
  const read = (scheme: unknown) =>
    readAgentCard({ name: 'a', securitySchemes: { s: scheme } }).securitySchemes;
  const oauth = (flows: object) => ({ oauth2SecurityScheme: { flows } });

  it.each<[unknown]>([
    [{ apiKeySecurityScheme: { location: 'header', name: 'x-key' } }],
    [{ openIdConnectSecurityScheme: { openIdConnectUrl: 'https://id.example' } }],
    [{ mtlsSecurityScheme: { description: 'client certificate' } }],
    [oauth({ clientCredentials: { tokenUrl: 'https://t', scopes: { read: 'r' } } })],
    [
      oauth({
        deviceCode: { deviceAuthorizationUrl: 'https://d', tokenUrl: 'https://t', scopes: {} },
      }),
    ],
    [oauth({ implicit: { authorizationUrl: 'https://a' } })],
    [oauth({ password: { tokenUrl: 'https://t' } })],
  ])('keep %j', (scheme) => {
    expect(read(scheme)).toEqual({ s: scheme });
  });

  it.each([[{}], [{ newSecurityScheme: {} }], [{ oauth2SecurityScheme: { flows: {} } }]])(
    'leave %j out',
    (scheme) => {
      expect(read(scheme)).toEqual({});
    }
  );
});
