'use strict';

const { zcAuth } = require('@zcatalyst/auth');
const { Datastore } = require('@zcatalyst/datastore');
const { OwnError } = require('./errors');

const TABLE = 'StripeBooksEntries';

module.exports = async function openStore(req) {
  // Admin scope, because Stripe is not a signed-in Catalyst user. The signature was checked before this.
  // Always pass the app to the service class, so calls run with the scope you chose.
  const app = await zcAuth.init(req, { scope: 'admin' });
  const db = new Datastore(app);

  return {
    insertEntry: (row) => db.table(TABLE).insertRow(row),

    async entryExists(key) {
      if (!/^[0-9a-f]{64}$/.test(key)) throw new OwnError('Unexpected entry key');
      return (await db.executeZCQLQuery(`SELECT ROWID FROM ${TABLE} WHERE entry_key = '${key}'`)).length > 0;
    }
  };
};
