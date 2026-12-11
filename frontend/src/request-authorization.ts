export class RequestError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "RequestError";
  }
}

const listeners = new Map<string, Set<(error: RequestError) => void>>();

export function subscribeAuthorizationFailure(token: string, listener: (error: RequestError) => void) {
  const subscriptions = listeners.get(token) || new Set<(error: RequestError) => void>();
  subscriptions.add(listener);
  listeners.set(token, subscriptions);
  return () => {
    subscriptions.delete(listener);
    if (!subscriptions.size) listeners.delete(token);
  };
}

export function hasAuthorizationScope(token: string) {
  return Boolean(listeners.get(token)?.size);
}

export function reportAuthorizationFailure(token: string, status: number) {
  if (status !== 401 && status !== 403) return;
  const error = new RequestError(status, status === 401 ? "Сессия истекла. Войдите снова или повторите проверку доступа." : "Доступ запрещён. Проверьте права и повторите попытку.");
  listeners.get(token)?.forEach(listener => listener(error));
  throw error;
}
