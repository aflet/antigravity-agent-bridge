export const uri = 'ui://opencode-executor/status.html';
export const appOnly = { ui: { resourceUri: uri, visibility: ['app'] } };

export function respond(text, extra = {}) {
  return { content: [{ type: 'text', text }], ...extra };
}

export function handle(handler) {
  return async (args, context) => {
    try {
      return await handler(args, context);
    } catch (error) {
      return respond(error.message, { isError: true });
    }
  };
}
