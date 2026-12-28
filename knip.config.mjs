// Observable pages are entry points. Keep imports from executable JS cells,
// including multiline named imports, without feeding Markdown to the JS parser.
export default {
  compilers: {
    md: source => [...source.matchAll(/^```js\b[^\n]*\n([\s\S]*?)^```/gm)]
      .map(([, cell]) => cell.replace(/"npm:((?:@[^/]+\/)?[\w-]+)(?:@[^"]+)?"/g, '"$1"')).join("\n"),
  },
  workspaces: {
    ".": {
      entry: ["scripts/*.cjs", "deploy/toolforge/*.cjs"],
      project: ["scripts/*.cjs", "deploy/toolforge/*.cjs"],
    },
    site: {
      entry: ["src/*.md", "src/portfolio.json.js", "src/components/site-search.js", "admin-server.cjs", "observablehq.config.js", "*.test.{mjs,cjs}", "data-build/*.cjs"],
      project: ["src/**/*.js", "src/*.md", "*.{js,cjs,mjs}", "data-build/*.cjs"],
      // Observable resolves these automatically for JSX and implicit d3 globals.
      ignoreDependencies: ["react", "react-dom", "d3"],
    },
  },
};
