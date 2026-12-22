---
title: Admin
toc: false
---

<link rel="stylesheet" href="admin.css">

```js
import {adminApp} from "./components/admin-app.js";

const manifest = FileAttachment("data/manifest.json").json();
```

```js
display(adminApp({api: globalThis.__wikiEconAdminApiBase || "http://127.0.0.1:3001/api", manifest, invalidation}));
```
