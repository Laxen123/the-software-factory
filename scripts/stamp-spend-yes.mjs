#!/usr/bin/env node
// Path-compat entry point for the coordination command.
import { main } from './coord/stamp-spend-yes.mjs';

process.exitCode = await main();
