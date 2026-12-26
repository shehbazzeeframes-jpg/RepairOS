import { ImportRunner } from './import-runner';
import { ImportWorker } from './import-worker';
import { ImportsController } from './imports.controller';
import { ImportsService } from './imports.service';

/** Sprint 7 §3 data import (customers + devices, open tickets). */
export const IMPORTS_CONTROLLERS = [ImportsController];
export const IMPORTS_PROVIDERS = [ImportsService, ImportRunner, ImportWorker];
