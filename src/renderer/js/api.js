App.api = {
  meta: () => window.agent.meta(),
  get: (path) => window.agent.get(path),
  post: (path, body) => window.agent.post(path, body),
  del: (path) => window.agent.del(path),
};
