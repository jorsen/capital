const app = require('./lib/app');
const { ensureSchema } = require('./lib/db');

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Capital Records running at http://localhost:${PORT}`);
  // The database setup is ~100 queries the first time (~25s from here, the
  // database being in US East): run it now instead of making the first
  // visitor wait for it.
  const started = Date.now();
  ensureSchema()
    .then(() => console.log(`Database ready (${((Date.now() - started) / 1000).toFixed(1)}s).`))
    .catch((err) => console.error('Database setup failed:', err.message));
});
