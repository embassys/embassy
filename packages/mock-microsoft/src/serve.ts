import { serveMockCli } from '@embassys/mock-provider';
import { createMockMicrosoft } from './mock.ts';

await serveMockCli(createMockMicrosoft());
