ALTER TABLE app_state ADD COLUMN chat_model_id uuid REFERENCES configurations(id);
