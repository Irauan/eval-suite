// Fingerprint-based suite selection. Pure: no I/O.
//
// A suite answers for its own folder and for the files its `covers` globs
// name (prompts, agent definitions, workflow code). Given the files a change
// touches, `selectSuites` answers the suites that must run; a suite whose
// stored fingerprint no longer matches its files is stale (`recordGate`).

// A glob as a regular expression: `**` crosses folders, `*` and `?` stay
// within one segment. Paths use `/`.
export function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index]!;
    if (char === "*") {
      if (glob[index + 1] === "*") {
        const slash = glob[index + 2] === "/";
        source += slash ? "(?:.*/)?" : ".*";
        index += slash ? 2 : 1;
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

export function matchesAny(path: string, globs: readonly string[]): boolean {
  return globs.some((glob) => globToRegExp(glob).test(path));
}

export type SelectableSuite = {
  readonly name: string;
  // The suite folder, relative to the project root, with `/`.
  readonly folder: string;
  readonly covers: readonly string[];
};

// The names of the suites `changedFiles` reach, sorted, each once. Paths
// are relative to the project root, with `/`.
export function selectSuites(changedFiles: readonly string[], suites: readonly SelectableSuite[]): readonly string[] {
  const reached = new Set<string>();
  for (const suite of suites) {
    const prefix = suite.folder === "" || suite.folder === "." ? "" : `${suite.folder.replace(/\/+$/, "")}/`;
    if (changedFiles.some((file) => (prefix === "" ? true : file.startsWith(prefix)) || matchesAny(file, suite.covers))) {
      reached.add(suite.name);
    }
  }
  return Object.freeze([...reached].sort());
}
