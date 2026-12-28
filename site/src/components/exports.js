import {addChartTools} from "./chart-tools.js";
import {canvasBlob, saveFile, svgImage} from "./save-image.js";
import {html} from "npm:htl@1.0.0";

/**
 * Convert an array of objects to a CSV string.
 */
function toCSV(data) {
  if (!data || data.length === 0) return "";
  const cols = Object.keys(data[0]);
  const header = cols.join(",");
  const rows = data.map(d => cols.map(c => {
    const v = d[c];
    if (v == null) return "";
    const s = String(v);
    return (s.includes(",") || s.includes('"') || s.includes("\n"))
      ? '"' + s.replace(/"/g, '""') + '"'
      : s;
  }).join(","));
  return [header, ...rows].join("\n");
}

async function svgToPNG(svgEl) {
  const {width, height} = svgEl.getBoundingClientRect();
  const img = await svgImage(svgEl, width, height);
  const scale = 2;
  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--theme-background").trim() || "#fff";
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);
  return canvasBlob(canvas);
}

/**
 * Print a single chart section as PDF, with note visible
 * and methodology details unfolded.
 */
function printChartSection(section) {
  // Open all <details> so methodology is visible in the PDF
  const details = section.querySelectorAll("details");
  const wasOpen = Array.from(details).map(d => d.open);
  details.forEach(d => { d.open = true; });

  // Mark the target for CSS print rules
  document.body.classList.add("wk-print-chart");
  section.classList.add("wk-print-target");

  const cleanup = () => {
    document.body.classList.remove("wk-print-chart");
    section.classList.remove("wk-print-target");
    details.forEach((d, i) => { d.open = wasOpen[i]; });
    window.removeEventListener("afterprint", cleanup);
  };
  window.addEventListener("afterprint", cleanup);
  try {
    window.print();
  } catch (error) {
    cleanup();
    throw error;
  }
}

/**
 * Wrap a Plot element with export buttons (CSV + PNG + PDF).
 * The PDF button prints the parent .chart-section with note and methodology.
 * Usage: withExport(Plot.plot({...}), data, "chart-name")
 */
export function withExport(plot, data, name) {
  const wrap = html`<div class="chart-export-wrap"></div>`;
  const bar = html`<div class="chart-export-bar">
    <button class="export-btn" data-type="csv" title="Download data as CSV">CSV</button>
    <button class="export-btn" data-type="png" title="Download chart as PNG">PNG</button>
    <button class="export-btn" data-type="pdf" title="Print chart with methodology as PDF">PDF</button>
  </div>`;
  const scopes = {
    workforce: "All namespaces · selected activity buckets",
    workforce_by_type: "All namespaces · selected activity buckets",
    community_editor_rates: "Registered editors · all activity levels",
    community_participation: "Registered editors · all activity levels",
    cohort_retention: "Registered editors · all edit counts",
    cohort_retention_by_age: "Registered editors · all edit counts",
    cohort_retention_comparison: "Registered editors · all edit counts",
    output: "Selected namespaces · all edit counts",
    revert_rate: "Selected namespaces · all edit counts",
    productivity: "Selected namespaces · all edit counts",
    activity_tiers: "All namespaces · selected activity buckets",
    tier_share: "All namespaces · selected activity buckets",
    community_composition: "All namespaces · selected activity buckets",
    acquisition_funnel: "Registered editors · all activity levels",
    ltv: "Registered editors · all activity levels",
    equilibrium: "Discussion and article edits · all activity levels",
    net_knowledge_retention: "All namespaces · selected activity buckets",
    productivity_by_tier: "All namespaces · selected activity buckets",
  };
  if (scopes[name]) wrap.append(html`<p class="chart-scope">${scopes[name]}</p>`);
  if (!data?.length) wrap.append(html`<p role="status">No data for this selection. Try another period or broaden the filters.</p>`);
  wrap.appendChild(plot);
  wrap.appendChild(bar);

  bar.querySelector('[data-type="csv"]').onclick = () => {
    saveFile(new Blob([toCSV(data)], {type: "text/csv"}), `${name}.csv`);
  };
  const png = bar.querySelector('[data-type="png"]');
  const message = html`<span role="status"></span>`;
  bar.appendChild(message);
  addChartTools(wrap, bar, plot, data, message);
  png.onclick = async () => {
    if (png.disabled) return;
    png.disabled = true;
    message.textContent = "";
    try {
      const svg = plot.matches("svg") ? plot : plot.querySelector("svg:last-child[viewBox]");
      if (!svg) throw new Error("Missing chart");
      saveFile(await svgToPNG(svg), name + ".png");
    } catch (error) {
      message.textContent = "PNG export failed. Retry or download CSV.";
      console.error("Could not export chart", error);
    } finally {
      png.disabled = false;
    }
  };
  bar.querySelector('[data-type="pdf"]').onclick = () => {
    const section = wrap.closest(".chart-section");
    if (section) printChartSection(section);
  };

  return wrap;
}

/**
 * Page-level export bar with PDF (print) and per-dataset CSV buttons.
 * Usage: pageExportBar([{name: "inequality", data: ineqData}, ...])
 */
export function pageExportBar(datasets) {
  const bar = html`<div class="page-export-bar">
    <strong>Download page data</strong>
    <button class="export-btn" data-action="pdf" title="Print / Save as PDF">Print or save as PDF</button>
    ${datasets.map(({name}) =>
      html`<button class="export-btn" data-action="csv" data-name="${name}" title="Download ${name} data as CSV">CSV · ${name.replaceAll("_", " ")}</button>`
    )}
  </div>`;

  bar.querySelector('[data-action="pdf"]').onclick = () => {
    bar.closest("dialog").close();
    window.print();
  };
  bar.querySelectorAll('[data-action="csv"]').forEach((btn, i) => {
    btn.onclick = () => {
      const ds = datasets[i];
      saveFile(new Blob([toCSV(ds.data)], {type: "text/csv"}), `${ds.name}.csv`);
    };
  });

  return html`<dialog class="download-page view-dialog" aria-label="Download page data">
    ${bar}<form method="dialog"><button type="submit">Close</button></form>
  </dialog>`;
}
