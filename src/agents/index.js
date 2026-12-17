import google from './google.js';
import copilot from './copilot.js';
import opencode from './opencode.js';
import editors from './editors.js';
import terminals from './terminals.js';
import smaller, { UNSUPPORTED } from './smaller.js';

export const AGENTS = [...google, ...copilot, ...opencode, ...editors, ...terminals, ...smaller];
export { UNSUPPORTED };
