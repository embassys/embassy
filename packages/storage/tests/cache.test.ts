import { cacheContract } from '@embassys/storage/contract';
import { memoryCache } from '../src/index.ts';

cacheContract('memory', async () => memoryCache());
