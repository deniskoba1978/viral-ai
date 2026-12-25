const app = require('express')();
app.use(require('express').json(), require('express').static(__dirname));
const cfg = require('./config.json');
app.get('/api/plans', (req, res) => res.json({ plans: cfg.plans }));
app.listen(process.env.PORT || 3000);
