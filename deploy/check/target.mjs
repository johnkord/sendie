// Never infer a live target from DNS, repository metadata, or Azure login state.
export function publicHost(args) {
  if (!args.length || (args.length === 1 && args[0] === '--published-only')) return null;
  const [mode, host] = args;
  if (args.length !== 2 || mode !== '--public' || typeof host !== 'string' || host.length > 253 ||
      !host.includes('.') || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
    throw new Error('A live check requires --public followed by the explicit lowercase DNS hostname you operate.');
  return host;
}
