// 不经过 magpie 单独运行，用于开发：node serve.mjs
import { startService } from "./lib/server.mjs";

const service = await startService({ port: Number(process.env.RELAY_INSPECTOR_PORT) || undefined });
console.log(`http://127.0.0.1:${service.port}/`);
