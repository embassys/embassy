import { blobContract } from '@embassys/storage/contract';
import { memoryBlobStore } from '../src/index.ts';

blobContract('memory', async () => memoryBlobStore());
