import type { DataSourceOptions } from 'typeorm';
import type { DbConfig, ShardTarget } from '../../config/env.js';
import { databaseName, mysqlOptions } from '../../database/database.js';
import { ordersDatabase } from '../orders.database.js';

/** Every orders shard's address: shard 0 = `<prefix>orders` on the main server, then ORDER_SHARDS in order. */
export function shardTargets(db: DbConfig): ShardTarget[] {
  return [{ host: db.host, port: db.port, database: databaseName(db, 'orders') }, ...db.orderShards];
}

/** DataSource options for one shard: the orders module's entities and migrations, on that shard's server. */
export function shardDataSourceOptions(db: DbConfig, target: ShardTarget, poolSize = db.poolSize): DataSourceOptions {
  return {
    ...mysqlOptions(db, ordersDatabase, poolSize),
    host: target.host,
    port: target.port,
    database: target.database,
    connectTimeout: 2_000,
  } as DataSourceOptions;
}
