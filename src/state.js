// What agentops last wrote, per target file, so a re-apply can tell its own output
// from a hand edit. Kept per machine (not in the profile), since paths differ per machine.
import path from 'node:path';
import { HOME, readJson, json, writeText } from './fsutil.js';

function stateFile() {
  const dir = process.env.AGENTOPS_STATE_DIR
    || path.join(process.env.XDG_STATE_HOME || path.join(HOME(), '.local', 'state'), 'agentops');
  return path.join(dir, 'state.json');
}

export function loadState() {
  return readJson(stateFile(), { files: {} });
}

export function saveState(state) {
  writeText(stateFile(), json(state));
}
