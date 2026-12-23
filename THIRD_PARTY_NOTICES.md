# Third-party source notices

## React Bits — CSS StarBorder

`web/src/components/ui/StarButton.tsx` and `StarButton.css` adapt the small,
CSS-only StarBorder variant from React Bits, copyright (c) 2025 David Haz.

Pinned revision: `c83b5e7e026f003af33ff9ebc3d93afb5c86ad22`.

- [Original component](https://github.com/DavidHDev/react-bits/blob/c83b5e7e026f003af33ff9ebc3d93afb5c86ad22/src/ts-default/Animations/StarBorder/StarBorder.tsx)
- [Original CSS](https://github.com/DavidHDev/react-bits/blob/c83b5e7e026f003af33ff9ebc3d93afb5c86ad22/src/ts-default/Animations/StarBorder/StarBorder.css)
- [Included license](third_party/react-bits/LICENSE.md): MIT + Commons Clause.

Local adaptations use a native button, phrasing-content spans, application
colors, disabled/focus states and reduced-motion handling. This variant was
chosen instead of the newer canvas implementation to avoid a continuous
JavaScript drawing loop or additional animation dependencies.

The component is incorporated into this application, not distributed as a
standalone component library. Its license has additional restrictions beyond
plain MIT; retain the included notice when distributing the application.

## Chart.js

`web/package.json` includes `chart.js` (`4.5.1`) as a runtime dependency, bundled
with the web application and used only by the Insights page.

- Copyright (c) 2014-2024 Chart.js Contributors
- License: MIT
- [Repository](https://github.com/chartjs/Chart.js)

## react-chartjs-2

`web/package.json` includes `react-chartjs-2` (`5.3.1`) as a runtime dependency,
bundled with the web application and used only by the Insights page.

- Copyright (c) 2020 Jeremy Ayerst
- License: MIT
- [Repository](https://github.com/reactchartjs/react-chartjs-2)

## Lobe Icons

The vendor logos in `web/src/insights/logos/` (except `other.svg`) are from
[`@lobehub/icons-static-svg` 1.107.0](https://www.npmjs.com/package/@lobehub/icons-static-svg/v/1.107.0).
The original SVGs are distributed with the application for local rendering.

[Source and license](https://github.com/lobehub/lobe-icons/blob/979a584b5e04a0354532c3ec296092ce57d9a9c9/LICENSE)

MIT License

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## EasyCLIProxyAPI Icon

`web/src/assets/ecpa-mark.webp` is derived from the application icon of
[`router-for-me/EasyCLIProxyAPI`](https://github.com/router-for-me/EasyCLIProxyAPI).

- Copyright (c) 2026 Router-For.ME
- License: MIT

## Oh-My-CPA Icon

The inline SVG mark for `oh-my-cpa` in `web/src/components/ReportingClientBadges.tsx`
is derived from `web/public/favicon.svg` in
[`WizisCool/oh-my-cpa`](https://github.com/WizisCool/oh-my-cpa).

- Copyright (c) 2026 JUNZE
- License: MIT
