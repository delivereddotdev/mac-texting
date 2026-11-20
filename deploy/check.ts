import { checkOnMini } from "./mini.ts";

process.exitCode = (await checkOnMini()).exitCode;
