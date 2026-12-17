/**
 * YNAB for Executor: a personal YNAB toolset with exact-ID writes, exact decimal money,
 * single-use previews, an undo journal in app SQLite, and approval for deletes.
 */
import { defineApp } from "apps";
import { requirements, tools } from "./src/app.ts";

export default defineApp(requirements, { tools });
