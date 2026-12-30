ALTER TABLE notebooks
  ADD COLUMN IF NOT EXISTS cell_count INTEGER NOT NULL DEFAULT 0;

WITH parsed AS (
  SELECT
    id,
    CASE
      WHEN jsonb_typeof(doc_json) = 'object' THEN doc_json
      WHEN jsonb_typeof(doc_json) = 'string'
       AND left(btrim(doc_json #>> '{}'), 1) = '{' THEN (doc_json #>> '{}')::jsonb
      ELSE NULL
    END AS doc_obj
  FROM notebooks
  WHERE cell_count = 0
    AND doc_json IS NOT NULL
)
UPDATE notebooks n
   SET cell_count = jsonb_array_length(p.doc_obj->'cells')
  FROM parsed p
 WHERE n.id = p.id
   AND p.doc_obj IS NOT NULL
   AND jsonb_typeof(p.doc_obj->'cells') = 'array'
   AND jsonb_array_length(p.doc_obj->'cells') > 0;
