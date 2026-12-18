import { resolvePort } from './port';

describe('resolvePort', () => {
  it('uses the command-line port over the environment variable', () => {
    expect(resolvePort(['--port', '3003'], '3001')).toBe(3003);
  });

  it('supports equals syntax and falls back to the environment or default', () => {
    expect(resolvePort(['--port=3004'])).toBe(3004);
    expect(resolvePort([], '3001')).toBe(3001);
    expect(resolvePort([])).toBe(3000);
  });

  it('rejects missing or invalid command-line ports', () => {
    expect(() => resolvePort(['--port'])).toThrow('Expected a port number after --port.');
    expect(() => resolvePort(['--port', 'abc'])).toThrow('Invalid port "abc"');
  });
});
