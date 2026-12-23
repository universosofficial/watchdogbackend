import { Router } from 'express';
import {
  searchRegistry,
  getPublicBlacklist,
  getRegistryStats
} from '../controllers/registryController.js';
import { authenticate } from '../middleware/auth.js';

const router = Router();

// Protected registry lookups (authenticated users only; prevents unauthenticated scraping)
router.get('/search', authenticate, searchRegistry);
router.get('/blacklist', authenticate, getPublicBlacklist);
router.get('/stats', authenticate, getRegistryStats);

export default router;
