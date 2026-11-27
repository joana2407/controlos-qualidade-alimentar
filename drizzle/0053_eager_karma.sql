CREATE TABLE `control_catalog_versions` (
	`id` int AUTO_INCREMENT NOT NULL,
	`module` varchar(48) NOT NULL,
	`revision` int NOT NULL,
	`catalog` json NOT NULL,
	`reason` varchar(500) NOT NULL,
	`changedByProfileId` int NOT NULL,
	`changedByName` varchar(160) NOT NULL,
	`changedBy` varchar(64) NOT NULL,
	`createdAt` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `control_catalog_versions_id` PRIMARY KEY(`id`),
	CONSTRAINT `control_catalog_module_revision_idx` UNIQUE(`module`,`revision`)
);
--> statement-breakpoint
ALTER TABLE `control_tasks` ADD `catalogSnapshot` json;