import { treaty } from "@elysiajs/eden";
import type { App } from "@hl-hft/api";

const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:4010";
export const api = treaty<App>(origin);
