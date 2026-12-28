/**
 * Package-local chunk file names shared by the client build preset, the Host
 * chunk route, the browser module system, and the publication closure check.
 * The preset names split output files with this pattern, the route serves only
 * matching names, the module system accepts only matching `chunk` registrations
 * and `./client.<name>.js` requests, and the closure check accepts such a request
 * when the entry file registers the chunk, so all of them read it from this one
 * module.
 * @module @deepseek-ai/dsh-client-modules/src/chunks
 */

/** File name of one package-local chunk emitted beside a package's Client entry: `client.<name>.js`. */
export const CLIENT_CHUNK_FILE = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/
