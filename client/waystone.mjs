#!/usr/bin/env node
// waystone — a local handoff ledger: boards, channels, threads, messages, tasks and cards. CLI entry; see docs/cli.md.
import { main } from './lib/cli.mjs';

process.exitCode = await main(process.argv.slice(2), process.env);
