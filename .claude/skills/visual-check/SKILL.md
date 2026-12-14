---
name: visual-check
description: Look at the Build Explorer in a browser and judge it — three views (Map, Rings, List), light and dark themes, hover, zoom, keyboard. Use after any change to src/webview or to the data the explorer shows.
---

# Visual check of the Build Explorer

The explorer runs outside VS Code as a static preview fed by the demo app's real build.

1. Build: `npm run build`, then make sure the demo has a build: `sandbox/demo/dist` must exist (else `npm run build` inside `sandbox/demo`).
2. Generate the preview: `npm run preview` (writes `out/preview/index.html`). Use `npm run preview -- --light` for the light theme.
3. Serve it: start the `explorer-preview` launch configuration (port 5178) and open `http://localhost:5178/preview/index.html` at 1400x820.
4. For each of **Map**, **Rings**, **List**, in **dark** and **light**:
   - screenshot the overview;
   - hover one item: tooltip appears, the path lights up (Rings);
   - click to zoom into the biggest package, then go back (Esc / center / breadcrumb);
   - the side panel bars are visible and proportional;
   - nothing overflows, overlaps or is cut at 1400x820 and at 900x600.
5. Keyboard: Tab reaches the view switch, the search, the list rows and the side panel links; focus is visible; Enter activates.
6. Console: no errors.

Judge against the product rule: **clean first**. Flag anything that adds noise: a second number where one is enough, a control nobody needs, a label that repeats another, decoration without meaning.

Stop the preview server and reset the viewport when done. Report what you saw with screenshots; do not say "looks good" without having looked.
