-- 新增可空绑定；不推断默认用户、不回填已看状态，也不启用自动删除。
ALTER TABLE "user_settings"
    ADD COLUMN IF NOT EXISTS "jellyfin_auto_delete_user_id" text;
