/** 按顺序开始，最多同时做 limit 件。有一件出错就不再开始新的。 */
export async function queue(tasks, limit = 3) {
  const results = [];
  const rest = [...tasks.entries()];
  const worker = async () => {
    for (let item = rest.shift(); item; item = rest.shift()) {
      try {
        results[item[0]] = await item[1]();
      } catch (error) {
        rest.length = 0;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

/** 同时最多发 limit 个请求。中转站嫌多（429）时改成一个一个发，再试一次。 */
export function gentle(limit = 3) {
  let active = 0;
  const waiting = [];
  const next = () => {
    while (active < limit && waiting.length) {
      active++;
      waiting.shift()();
    }
  };
  const turn = async (send) => {
    await new Promise((go) => {
      waiting.push(go);
      next();
    });
    try {
      return await send();
    } finally {
      active--;
      next();
    }
  };
  return async (send) => {
    const before = limit;
    try {
      return await turn(send);
    } catch (error) {
      if (error.status !== 429 || before === 1) throw error;
      limit = 1;
      return turn(send);
    }
  };
}
