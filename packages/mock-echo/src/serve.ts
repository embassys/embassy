import { serveMockCli } from '@embassys/mock-provider';
import { createMockEcho } from './mock.ts';

await serveMockCli(createMockEcho());
