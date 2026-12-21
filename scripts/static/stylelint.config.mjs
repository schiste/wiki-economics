import {globSync, readFileSync} from "node:fs";
import stylelint from "stylelint";

// Observable and KaTeX supply these classes at runtime.
const classes = new Set(["observablehq--block", "observablehq--dark", "katex-display", "observablehq-link"]);
for (const path of globSync(["site/src/**/*.{js,md}", "site/observablehq.config.js", "site/site-footer.js"])) {
  for (const token of readFileSync(path, "utf8").matchAll(/[\w-]+/g)) classes.add(token[0]);
}

const ruleName = "dashboard/used-class";
const plugin = stylelint.createPlugin(ruleName, () => (root, result) => {
  root.walkRules(node => {
    for (const [selector] of node.selector.matchAll(/\.[a-zA-Z_][\w-]*/g)) {
      if (!classes.has(selector.slice(1))) {
        stylelint.utils.report({ruleName, result, node, word: selector,
          message: `No dashboard source uses ${selector}`});
      }
    }
  });
});

export default {plugins: [plugin], rules: {[ruleName]: true}};
