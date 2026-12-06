import { serveMockCli } from '@embassys/mock-provider';
import { createMockGoogle } from './mock.ts';

await serveMockCli(createMockGoogle());
