import {copyLink} from "./explore.js";
import {html} from "npm:htl@1.0.0";

function chartTable(data) {
  const panel = html`<div class="chart-table" tabindex="0"></div>`;
  if (!data?.length) {
    panel.textContent = "No data for this selection.";
    return panel;
  }
  const fields = Object.keys(data[0]);
  const body = html`<tbody></tbody>`;
  const more = html`<button class="view-action" type="button">Show more rows</button>`;
  panel.append(html`<table><thead><tr>${fields.map(key => html`<th scope="col">${key.replaceAll("_", " ")}</th>`)}</tr></thead>${body}</table>`, more);
  let offset = 0;
  function show() {
    for (const row of data.slice(offset, offset + 50)) {
      body.append(html`<tr>${fields.map(key => html`<td>${row[key] ?? "—"}</td>`)}</tr>`);
    }
    offset += 50;
    more.hidden = offset >= data.length;
  }
  more.onclick = show;
  show();
  return panel;
}

// Observable Plot swatches correspond to the same paint on paths, dots and bars.
function interactiveLegend(plot) {
  const swatches = plot.querySelectorAll('span[class*="-swatch"]');
  if (swatches.length < 2) return;
  const groups = [];
  for (const swatch of swatches) {
    const paint = swatch.querySelector("svg")?.getAttribute("fill");
    if (!paint) continue;
    const marks = [...plot.querySelectorAll("svg[viewBox] g[aria-label] [stroke], svg[viewBox] g[aria-label] [fill]")]
      .filter(mark => mark.getAttribute("stroke") === paint || mark.getAttribute("fill") === paint);
    if (marks.length) groups.push({swatch, marks});
  }
  for (const group of groups) {
    const {swatch, marks} = group;
    swatch.tabIndex = 0;
    swatch.setAttribute("role", "button");
    swatch.setAttribute("aria-pressed", "true");
    swatch.title = "Focus to highlight. Click to show or hide.";
    const highlight = active => {
      for (const other of groups) if (group !== other) {
        for (const mark of other.marks) mark.classList.toggle("muted-series", active);
      }
    };
    swatch.onmouseenter = swatch.onfocus = () => highlight(true);
    swatch.onmouseleave = swatch.onblur = () => highlight(false);
    swatch.onclick = () => {
      const shown = swatch.getAttribute("aria-pressed") !== "true";
      swatch.setAttribute("aria-pressed", String(shown));
      for (const mark of marks) mark.style.visibility = shown ? "" : "hidden";
      highlight(false);
    };
    swatch.onkeydown = event => {
      if (event.key === " " || event.key === "Enter") { event.preventDefault(); swatch.click(); }
    };
  }
}

export function addChartTools(wrap, bar, plot, data, message) {
  const table = html`<button type="button" class="export-btn" aria-expanded="false">View data</button>`;
  const expand = html`<button type="button" class="export-btn">Expand</button>`;
  const copy = html`<button type="button" class="export-btn">Copy link</button>`;
  bar.prepend(table, expand, copy);
  let panel;
  table.onclick = () => {
    if (!panel) {
      panel = chartTable(data);
      wrap.append(panel);
    } else panel.hidden = !panel.hidden;
    table.setAttribute("aria-expanded", String(!panel.hidden));
    table.textContent = panel.hidden ? "View data" : "Hide data";
  };
  copy.onclick = () => copyLink(message, wrap.closest(".chart-section, section")?.querySelector("h2")?.id);
  expand.onclick = () => {
    const close = html`<button type="button" class="view-action">Close</button>`;
    const heading = wrap.closest(".chart-section, section")?.querySelector("h2")?.innerText;
    const dialog = html`<dialog class="chart-dialog" aria-label=${heading || "Expanded chart"}>${close}<strong>${heading}</strong></dialog>`;
    wrap.append(dialog);
    dialog.append(plot);
    close.onclick = () => dialog.close();
    dialog.onclose = () => { bar.before(plot); dialog.remove(); expand.focus(); };
    dialog.showModal();
  };
  interactiveLegend(plot);
}
