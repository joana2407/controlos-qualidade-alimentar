ALTER TABLE `fragile_items` ADD `routineAnchorDate` varchar(10);--> statement-breakpoint
ALTER TABLE `fragile_items` ADD `routineEffectiveFrom` varchar(10);--> statement-breakpoint
ALTER TABLE `fragile_items` ADD `anticipationBusinessDays` int DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `fragile_items` ADD `responsibleProfileId` int;--> statement-breakpoint
ALTER TABLE `fragile_items` ADD `substituteProfileId` int;