export const DAG_SCHEMA_SQL = `
  CREATE TABLE execution_dags (
    tenant_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    definition_json TEXT NOT NULL CHECK (json_valid(definition_json)),
    PRIMARY KEY (tenant_id, owner_user_id, execution_id),
    FOREIGN KEY (tenant_id, owner_user_id, execution_id)
      REFERENCES executions (tenant_id, owner_user_id, execution_id)
  ) STRICT;

  CREATE TRIGGER execution_dags_no_update BEFORE UPDATE ON execution_dags
    BEGIN SELECT RAISE(ABORT, 'immutable DAG definition'); END;
  CREATE TRIGGER execution_dags_no_delete BEFORE DELETE ON execution_dags
    BEGIN SELECT RAISE(ABORT, 'immutable DAG definition'); END;

  CREATE TABLE execution_dag_receipt_data (
    tenant_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    data_json TEXT NOT NULL CHECK (json_valid(data_json)),
    PRIMARY KEY (tenant_id, owner_user_id, execution_id),
    FOREIGN KEY (tenant_id, owner_user_id, execution_id)
      REFERENCES executions (tenant_id, owner_user_id, execution_id)
  ) STRICT;

  CREATE TRIGGER execution_dag_receipt_data_no_update BEFORE UPDATE ON execution_dag_receipt_data
    BEGIN SELECT RAISE(ABORT, 'immutable DAG receipt data'); END;
  CREATE TRIGGER execution_dag_receipt_data_no_delete BEFORE DELETE ON execution_dag_receipt_data
    BEGIN SELECT RAISE(ABORT, 'immutable DAG receipt data'); END;
`
