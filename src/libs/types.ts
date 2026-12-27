export type SQLValue = unknown;
export type SQLResult = unknown;

export interface PGQuery {
  text: string;
  values: SQLValue[];
}
