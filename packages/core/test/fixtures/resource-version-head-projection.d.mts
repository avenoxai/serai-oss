/** Types for the shared SQL fixture; keep in sync with its .mjs exports. */
export declare const projectionMigrationName: string;
export declare const projectionMigration: string;
export declare const projectionFixtureSchema: string;
export declare const seedProjectionScope: string;
export declare const seedProjectionContract: string;
export declare const projectionParitySql: string;
export declare const projectionContractSql: string;

export declare function U(n: number, group?: string): string;
export declare const WS: string;
export declare const PROJECT: string;
export declare const PROJECT_2: string;
export declare const OWNER: string;
export declare const VIEWER: string;
export declare const OTHER: string;
export declare const WS_OTHER: string;
export declare const PROJECT_OTHER: string;
export declare const OWNER_OTHER: string;
export declare const PEN: string;
export declare const PEN_PROJECT: string;
export declare const HOLDING_OWNER: string;

export interface AppendVersionOptions {
  workspace?: string;
  project?: string | null;
  owner?: string;
  time?: string;
  kind?: string;
}

export declare function appendVersion(n: number, resource?: number, options?: AppendVersionOptions): string;
export declare function seedLongLineages(lineages: number, depth: number): string;
export declare function headReadQuery(relation?: string, pageSize?: number): string;
