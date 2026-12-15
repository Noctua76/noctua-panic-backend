ALTER TABLE shift_report_video_captures
 ADD COLUMN voice_recording_ready boolean NOT NULL DEFAULT false,
 ADD COLUMN voice_recording_ever_ready boolean NOT NULL DEFAULT false,
 ADD COLUMN audio_interruptions jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(audio_interruptions) = 'array' AND jsonb_array_length(audio_interruptions) <= 16);
