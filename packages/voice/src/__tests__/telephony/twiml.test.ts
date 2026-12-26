import { describe, it, expect } from 'vitest';
import { escapeXml, twilioStreamTwiml } from '../../telephony/twiml';
import { TWILIO_SESSION_TOKEN_PARAMETER } from '../../telephony/twilio-security';

describe('twilioStreamTwiml', () => {
  it('connects the call to a bidirectional stream with its parameters', () => {
    expect(
      twilioStreamTwiml({
        url: 'wss://voice.example.com/twilio',
        token: 'tok_123',
        parameters: { caller: '+15550001' },
        statusCallback: 'https://voice.example.com/status',
        statusCallbackMethod: 'POST',
      })
    ).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Connect>' +
        '<Stream url="wss://voice.example.com/twilio" statusCallback="https://voice.example.com/status" statusCallbackMethod="POST">' +
        '<Parameter name="caller" value="+15550001"/>' +
        `<Parameter name="${TWILIO_SESSION_TOKEN_PARAMETER}" value="tok_123"/>` +
        '</Stream></Connect></Response>'
    );
  });

  it('escapes attribute values', () => {
    const twiml = twilioStreamTwiml({
      url: 'wss://voice.example.com/twilio',
      name: `a"b'c`,
      parameters: { note: '<script>&"x"</script>' },
    });
    expect(twiml).toContain('name="a&quot;b&apos;c"');
    expect(twiml).toContain('value="&lt;script&gt;&amp;&quot;x&quot;&lt;/script&gt;"');
    expect(twiml).not.toContain('<script>');
  });

  it.each([
    ['ws://a.example/s', 'wss://'],
    ['wss://a.example/s?x=1', 'query string'],
    ['wss://a.example/s?', 'query string'],
    ['wss://a.example/s#x', 'fragment'],
    ['wss://a.example/s#', 'fragment'],
    ['wss://user:pass@a.example/s', 'credentials'],
    ['wss://user@a.example/s', 'credentials'],
    ['not a url', 'not a URL'],
  ])('refuses to stream to %s', (url, message) => {
    expect(() => twilioStreamTwiml({ url })).toThrow(message);
  });

  it('takes http and https status callbacks only', () => {
    const url = 'wss://a.example/s';
    expect(twilioStreamTwiml({ url, statusCallback: 'http://a.example/cb' })).toContain(
      'statusCallback="http://a.example/cb"'
    );
    expect(() => twilioStreamTwiml({ url, statusCallback: 'javascript:alert(1)' })).toThrow('http');
    expect(() => twilioStreamTwiml({ url, statusCallback: '/cb' })).toThrow('not a URL');
  });

  it('refuses parameters that are too long, have no name or take the token name', () => {
    const url = 'wss://a.example/s';
    expect(() => twilioStreamTwiml({ url, parameters: { k: 'v'.repeat(500) } })).toThrow(
      'too long'
    );
    expect(() => twilioStreamTwiml({ url, parameters: { k: 'v'.repeat(499) } })).not.toThrow();
    expect(() => twilioStreamTwiml({ url, parameters: { '': 'v' } })).toThrow('cannot be empty');
    expect(() =>
      twilioStreamTwiml({
        url: 'wss://a.example/s',
        token: 't',
        parameters: { [TWILIO_SESSION_TOKEN_PARAMETER]: 'x' },
      })
    ).toThrow('reserved');
  });

  it.each(['\u0001', '\u001f', '\ufffe', '\uffff', '\ud800b', '\udbff', '\udc00', '\udfff'])(
    'refuses %j, which XML cannot hold',
    (value) => {
      expect(() => escapeXml(`a${value}`)).toThrow(
        'cannot contain control characters or unpaired surrogates'
      );
    }
  );

  it('keeps text XML can hold', () => {
    const text = 'tab\tline\r\n \u{10000} \u{1f600} \u{10ffff} \ue000 \ufffd';
    expect(escapeXml(text)).toBe(text);
  });
});
