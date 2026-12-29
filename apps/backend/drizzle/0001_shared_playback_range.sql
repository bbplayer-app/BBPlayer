ALTER TABLE "shared_playlist_tracks" ADD COLUMN "playback_range" jsonb;--> statement-breakpoint
ALTER TABLE "shared_playlist_tracks" ADD COLUMN "range_duration" double precision;