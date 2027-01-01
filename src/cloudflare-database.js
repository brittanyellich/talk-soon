// The same functions as node-database.js, on a Durable Object's own storage.
export const cloudflareDatabase = (storage) => {
  // Read in full straight away: a cursor can change while something else runs.
  const all = (sql, ...values) => storage.sql.exec(sql, ...values).toArray();
  return {
    all,
    get: (sql, ...values) => all(sql, ...values)[0],
    run: (sql, ...values) => {
      all(sql, ...values);
    },
    exec: (sql) => {
      all(sql);
    },
    together: (work) => storage.transactionSync(work),
    close() {},
  };
};
