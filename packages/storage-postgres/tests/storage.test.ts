import { storageContract } from '@embassys/storage/contract';
import { testStorage } from '../testing/index.ts';

storageContract('postgres', testStorage);
