import express from 'express';
import AdminController from './controller';
import CampaignController from '../notification/campaignController';
import { adminAuth } from '../../middleware/adminAuth';

const router = express.Router();

router.post('/login', AdminController.login);

router.get('/stats', adminAuth, AdminController.getStats);

router.get('/users', adminAuth, AdminController.listUsers);
router.get('/users/:id', adminAuth, AdminController.getUser);
router.patch('/users/:id', adminAuth, AdminController.updateUser);
router.delete('/users/:id', adminAuth, AdminController.deleteUser);

router.get('/coach-applications', adminAuth, AdminController.listCoaches);
router.post('/coach-applications/:id/approve', adminAuth, AdminController.approveCoachApplication);
router.post('/coach-applications/:id/decline', adminAuth, AdminController.declineCoachApplication);

router.post('/notifications/broadcast', adminAuth, AdminController.broadcastNotification);
router.get('/notifications/history', adminAuth, AdminController.notificationHistory);
router.post('/notifications/campaigns', adminAuth, CampaignController.create);
router.get('/notifications/campaigns', adminAuth, CampaignController.list);
router.get('/notifications/campaigns/:id', adminAuth, CampaignController.get);
router.get('/notifications/campaigns/:id/recipients', adminAuth, CampaignController.listRecipients);
router.post('/notifications/campaigns/:id/send', adminAuth, CampaignController.send);
router.post('/notifications/campaigns/:id/continue', adminAuth, CampaignController.resume);
router.post('/notifications/campaigns/:id/receipts', adminAuth, CampaignController.receipts);

router.get('/revenue', adminAuth, AdminController.getRevenue);

router.get('/groups', adminAuth, AdminController.listGroups);
router.get('/groups/:id', adminAuth, AdminController.getGroup);

router.get('/programs', adminAuth, AdminController.listPrograms);
router.get('/programs/:id', adminAuth, AdminController.getProgram);
router.get('/programs/:id/members', adminAuth, AdminController.listProgramMembers);
router.get('/programs/:id/workouts', adminAuth, AdminController.listProgramWorkouts);

export default router;
