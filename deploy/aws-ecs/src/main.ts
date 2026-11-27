/**
 * `cdk synth` and `cdk deploy` run this (see `cdk.json`). The configuration
 * file is `embassy.config.json` next to `cdk.json`, or `-c config=<file>`.
 */
import { resolve } from 'node:path';
import { App } from 'aws-cdk-lib';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';

// The context the CLI passes (-c, cdk.json) arrives in the environment; read it from a bare App that never writes.
const context = new App({ autoSynth: false }).node.tryGetContext('config') as unknown;
const path = resolve(typeof context === 'string' ? context : 'embassy.config.json');
buildApp(loadConfig(path)).app.synth();
