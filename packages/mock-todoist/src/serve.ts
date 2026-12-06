import { serveMockCli } from '@embassys/mock-provider';
import { createMockTodoist } from './mock.ts';

await serveMockCli(createMockTodoist());
