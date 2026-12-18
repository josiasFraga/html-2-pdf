export function resolvePort(args: string[], envPort?: string): number {
  const portArgument = args
    .slice()
    .reverse()
    .find((arg) => arg === '--port' || arg.startsWith('--port='));

  let cliPort: string | undefined;
  if (portArgument === '--port') {
    const portIndex = args.lastIndexOf(portArgument);
    cliPort = args[portIndex + 1];
    if (!cliPort || cliPort.startsWith('--')) {
      throw new Error('Expected a port number after --port.');
    }
  } else if (portArgument) {
    cliPort = portArgument.slice('--port='.length);
  }

  const value = cliPort ?? envPort ?? '3000';
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port "${value}"; expected an integer from 1 to 65535.`);
  }
  return port;
}
