ALTER TABLE notebooks
  ADD COLUMN IF NOT EXISTS cell_count INTEGER NOT NULL DEFAULT 0;

UPDATE notebooks
   SET cell_count = jsonb_array_length(COALESCE(doc_json->'cells', '[]'::jsonb))
 WHERE cell_count = 0
   AND doc_json IS NOT NULL
   AND jsonb_typeof(doc_json->'cells') = 'array'
   AND jsonb_array_length(doc_json->'cells') > 0;
