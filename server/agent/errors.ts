export class AgentError extends Error {
  constructor(
    message: string,
    readonly fatal = false
  ) {
    super(message);
  }
}
