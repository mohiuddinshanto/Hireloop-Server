const express = require('express');
const cors = require('cors');
const Stripe = require('stripe');
const app = express();
require('dotenv').config()
const port = process.env.PORT || 5000;

app.use(cors({
  origin: (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/$/, ''),
  credentials: true
}));

const { MongoClient, ServerApiVersion, ObjectId } = require('mongodb');
const escapeRegex = (value) => String(value).trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

app.get('/', (req, res) => {
    res.json({ message: 'HireLoop API is running' });
});

const uri = process.env.MONGODB_URI;

const client = new MongoClient(uri, {
    serverApi: {
        version: ServerApiVersion.v1,
        strict: true,
        deprecationErrors: true,
    }
});

const stripeWebhookHandler = async (req, res) => {
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    const stripeSecret = process.env.STRIPE_SECRET_KEY;
    const signature = req.headers['stripe-signature'];
    if (!webhookSecret || !stripeSecret) {
        return res.status(503).json({ message: 'Stripe webhooks are not configured' });
    }
    if (!signature) return res.status(400).json({ message: 'Missing Stripe signature' });

    let event;
    try {
        const stripe = new Stripe(stripeSecret);
        event = stripe.webhooks.constructEvent(req.body, signature, webhookSecret);
    } catch (err) {
        return res.status(400).json({ message: `Invalid Stripe webhook: ${err.message}` });
    }

    try {
        const stripe = new Stripe(stripeSecret);
        await client.connect();
        const database = client.db(process.env.APP_DB_NAME || 'Hireloop_db');
        const authDatabase = client.db(process.env.AUTH_DB_NAME || process.env.APP_DB_NAME || 'Hireloop_db');
        const usersCollection = authDatabase.collection('user');
        const subscriptionsCollection = database.collection('subscriptions');
        const eventsCollection = database.collection('stripeEvents');

        if (await eventsCollection.findOne({ _id: event.id })) {
            return res.json({ received: true, duplicate: true });
        }

        if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
            const session = event.data.object;
            const userId = session.client_reference_id || session.metadata?.userId;
            const planId = session.metadata?.planId;
            const paid = session.payment_status === 'paid' || session.payment_status === 'no_payment_required';
            const subscription = session.subscription
                ? await stripe.subscriptions.retrieve(session.subscription)
                : null;
            const subscriptionActive = subscription && ['active', 'trialing'].includes(subscription.status);
            if (session.mode === 'subscription' && paid && subscriptionActive && ObjectId.isValid(userId || '') && planId) {
                const userObjectId = new ObjectId(userId);
                const user = await usersCollection.findOne({ _id: userObjectId });
                const allowedPlan = user && planId.startsWith(`${user.role}_`) && planId !== `${user.role}_free`;
                if (allowedPlan) {
                    await usersCollection.updateOne({ _id: userObjectId }, { $set: { plan: planId, stripeSubscriptionId: subscription.id } });
                    await subscriptionsCollection.updateOne(
                        { checkoutSessionId: session.id },
                        { $set: {
                            userId,
                            email: user.email,
                            planId,
                            checkoutSessionId: session.id,
                            stripeCustomerId: session.customer || null,
                            stripeSubscriptionId: subscription.id,
                            status: subscription.status,
                            UpdatedAt: new Date()
                        }, $setOnInsert: { CreatedAt: new Date() } },
                        { upsert: true }
                    );
                }
            }
        }

        if (event.type === 'customer.subscription.created' || event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
            const eventSubscription = event.data.object;
            const subscription = event.type === 'customer.subscription.deleted'
                ? eventSubscription
                : await stripe.subscriptions.retrieve(eventSubscription.id);
            const userId = subscription.metadata?.userId;
            if (ObjectId.isValid(userId || '')) {
                const userObjectId = new ObjectId(userId);
                const user = await usersCollection.findOne({ _id: userObjectId });
                if (user) {
                    const isActive = event.type !== 'customer.subscription.deleted' && ['active', 'trialing'].includes(subscription.status);
                    const planId = isActive && subscription.metadata?.planId?.startsWith(`${user.role}_`)
                        ? subscription.metadata.planId
                        : `${user.role === 'recruiter' ? 'recruiter' : 'seeker'}_free`;
                    const isCurrentSubscription = !user.stripeSubscriptionId || user.stripeSubscriptionId === subscription.id;
                    if (isCurrentSubscription) {
                        await usersCollection.updateOne(
                            { _id: userObjectId },
                            { $set: { plan: planId, stripeSubscriptionId: isActive ? subscription.id : null } }
                        );
                    }
                    await subscriptionsCollection.updateOne(
                        { stripeSubscriptionId: subscription.id },
                        { $set: {
                            userId,
                            email: user.email,
                            planId,
                            stripeCustomerId: subscription.customer || null,
                            stripeSubscriptionId: subscription.id,
                            status: event.type === 'customer.subscription.deleted' ? 'canceled' : subscription.status,
                            UpdatedAt: new Date()
                        }, $setOnInsert: { CreatedAt: new Date() } },
                        { upsert: true }
                    );
                }
            }
        }

        try {
            await eventsCollection.insertOne({ _id: event.id, type: event.type, processedAt: new Date() });
        } catch (err) {
            if (err.code !== 11000) throw err;
        }
        return res.json({ received: true });
    } catch (err) {
        console.error('Stripe webhook processing failed:', err.message);
        return res.status(500).json({ message: 'Webhook processing failed' });
    }
};

// Stripe requires the unparsed request body to verify webhook signatures.
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), stripeWebhookHandler);
let databaseReady = Promise.resolve();
app.use('/api', (req, res, next) => {
    databaseReady.then(() => next()).catch(() => {
        res.status(503).json({ message: 'Database is unavailable' });
    });
});
app.use(express.json({ limit: '10mb' }));

async function run() {
    try {
        await client.connect();

        const database = client.db(process.env.APP_DB_NAME || "Hireloop_db");
        const authDatabase = client.db(process.env.AUTH_DB_NAME || process.env.APP_DB_NAME || "Hireloop_db");
        const jobCollection = database.collection("jobs");
        const companyCollection = database.collection("companies");
        const usersCollection = authDatabase.collection("user");
        const applicationsCollection = database.collection("applications");
        const plansCollection = database.collection("plans");
        const subscriptionsCollection = database.collection("subscriptions");
        const sessionsCollection = authDatabase.collection("session");

        const authenticate = async (req, res, next, optional = false) => {
            try {
                const authHeader = req.headers.authorization;
                if (!authHeader) {
                    return optional ? next() : res.status(401).json({ message: 'Unauthorized access' });
                }
                const [scheme, token] = authHeader.split(' ');
                if (scheme !== 'Bearer' || !token) {
                    return res.status(401).json({ message: 'Unauthorized access' });
                }
                const session = await sessionsCollection.findOne({ token, expiresAt: { $gt: new Date() } });
                if (!session) {
                    return res.status(401).json({ message: 'Invalid session' });
                }
                const userId = String(session.userId);
                const userQueryId = ObjectId.isValid(userId) ? new ObjectId(userId) : session.userId;
                const user = await usersCollection.findOne({ _id: userQueryId });
                if (!user) {
                    return res.status(401).json({ message: 'Invalid session' });
                }
                req.user = user;
                req.userId = String(user._id);
                next();
            } catch (err) {
                return res.status(500).json({ message: 'Authentication error' });
            }
        }

        const verifyToken = (req, res, next) => authenticate(req, res, next);
        const optionalToken = (req, res, next) => authenticate(req, res, next, true);

        const allowRoles = (...roles) => (req, res, next) => {
            if (!roles.includes(req.user?.role)) {
                return res.status(403).json({ message: 'Forbidden access' });
            }
            next();
        };

        const seekerVerify = allowRoles('seeker');
        const recruiterVerify = allowRoles('recruiter');
        const adminVerify = allowRoles('admin');

        // Stats
        app.get('/api/stats', async (req, res) => {
            try {
                const pipeline = [
                    { $group: { _id: "$type", count: { $sum: 1 } } },
                    { $project: { type: '$_id', _id: 0, count: 1 } },
                    { $sort: { count: -1 } }
                ];
                const result = await jobCollection.aggregate(pipeline).toArray();
                res.json(result);
            } catch (err) {
                res.status(500).json({ message: 'Failed to fetch stats' });
            }
        })

        // Companies
        app.get("/api/companies", verifyToken, adminVerify, async (req, res) => {
            try {
                const companies = await companyCollection.find().toArray();
                for (const company of companies) {
                    company.jobCount = await jobCollection.countDocuments({ companyId: company._id.toString() });
                }
                res.json(companies);
            } catch (err) {
                res.status(500).json({ message: 'Failed to fetch companies' });
            }
        });

        app.get('/api/public/companies', async (req, res) => {
            try {
                const companies = await companyCollection.find(
                    { status: 'approved' },
                    { projection: { name: 1, industry: 1, location: 1, employeeCount: 1, description: 1, logo: 1, website: 1 } }
                ).toArray();
                const companyIds = companies.map((company) => company._id.toString());
                const counts = await jobCollection.aggregate([
                    { $match: { companyId: { $in: companyIds }, status: 'active' } },
                    { $group: { _id: '$companyId', count: { $sum: 1 } } }
                ]).toArray();
                const countByCompany = new Map(counts.map((entry) => [entry._id, entry.count]));
                res.json(companies.map((company) => ({
                    ...company,
                    jobCount: countByCompany.get(company._id.toString()) || 0
                })));
            } catch (err) {
                res.status(500).json({ message: 'Failed to fetch public companies' });
            }
        });

        app.get('/api/public/companies/:id', async (req, res) => {
            try {
                if (!ObjectId.isValid(req.params.id)) {
                    return res.status(400).json({ message: 'Invalid company ID' });
                }
                const company = await companyCollection.findOne(
                    { _id: new ObjectId(req.params.id), status: 'approved' },
                    { projection: { name: 1, industry: 1, location: 1, employeeCount: 1, description: 1, logo: 1, website: 1 } }
                );
                if (!company) return res.status(404).json({ message: 'Company not found' });
                res.json(company);
            } catch (err) {
                res.status(500).json({ message: 'Failed to fetch company' });
            }
        });

        app.get('/api/my/companies', verifyToken, recruiterVerify, async (req, res) => {
            try {
                const result = await companyCollection.findOne({ recruiterId: req.userId });
                res.json(result || {});
            } catch (err) {
                res.status(500).json({ message: 'Failed to fetch company' });
            }
        });

        app.post('/api/companies', verifyToken, recruiterVerify, async (req, res) => {
            try {
                const { name, website, industry, location, employeeCount, description, logo } = req.body;
                if (!name || !industry || !location || !employeeCount) {
                    return res.status(400).json({ message: 'Name, industry, location, and employee count are required' });
                }
                const existingCompany = await companyCollection.findOne({ recruiterId: req.userId });
                if (existingCompany) {
                    return res.status(409).json({ message: 'This recruiter already has a company profile' });
                }
                const newCompany = {
                    name, website, industry, location, employeeCount,
                    description: description || '',
                    logo: logo || '',
                    status: 'pending',
                    recruiterId: req.userId,
                    CreatedAt: new Date()
                }
                const result = await companyCollection.insertOne(newCompany);
                res.status(201).json(result);
            } catch (err) {
                res.status(500).json({ message: 'Failed to create company' });
            }
        });

        app.patch('/api/companies/:id', verifyToken, adminVerify, async (req, res) => {
            try {
                const id = req.params.id;
                const { status } = req.body;
                if (!ObjectId.isValid(id)) {
                    return res.status(400).json({ message: 'Invalid company ID' });
                }
                if (!['pending', 'approved', 'rejected'].includes(status)) {
                    return res.status(400).json({ message: 'Invalid status value' });
                }
                const filter = { _id: new ObjectId(id) };
                const updateDocument = { $set: { status } };
                const result = await companyCollection.updateOne(filter, updateDocument);
                if (result.matchedCount === 0) {
                    return res.status(404).json({ message: 'Company not found' });
                }
                res.json(result);
            } catch (err) {
                res.status(500).json({ message: 'Failed to update company' });
            }
        });

        // Jobs
        app.get('/api/jobs', optionalToken, async (req, res) => {
            try {
                const query = {};
                const requestedStatus = req.query.status;
                if (requestedStatus && requestedStatus !== 'active') {
                    if (!['recruiter', 'admin'].includes(req.user?.role)) {
                        return res.status(403).json({ message: 'Forbidden access' });
                    }
                    if (req.user.role === 'recruiter') query.recruiterId = req.userId;
                    if (!['paused', 'closed', 'pending', 'rejected'].includes(requestedStatus)) {
                        return res.status(400).json({ message: 'Invalid job status' });
                    }
                    query.status = requestedStatus;
                } else {
                    query.status = 'active';
                }
                if (req.query.search) {
                    const search = escapeRegex(req.query.search);
                    query.$or = [
                        { title: { $regex: search, $options: 'i' } },
                        { companyName: { $regex: search, $options: 'i' } },
                        { location: { $regex: search, $options: 'i' } }
                    ]
                }
                if (req.query.location) query.location = { $regex: escapeRegex(req.query.location), $options: 'i' };
                if (req.query.type) query.type = req.query.type;
                if (req.query.category) query.category = req.query.category;
                if (req.query.isRemote) query.isRemote = req.query.isRemote === 'true';
                if (req.query.companyId) query.companyId = req.query.companyId;
                if (req.query.page) {
                    const page = parseInt(req.query.page) || 1;
                    const perPage = parseInt(req.query.perPage) || 9;
                    const skipItems = (page - 1) * perPage;
                    const total = await jobCollection.countDocuments(query);
                    const jobs = await jobCollection.find(query).skip(skipItems).limit(perPage).toArray();
                    return res.json({ total, jobs });
                }

                const result = await jobCollection.find(query).toArray();
                res.json(result);
            } catch (err) {
                res.status(500).json({ message: 'Failed to fetch jobs' });
            }
        })

        app.get('/api/jobs/:id', optionalToken, async (req, res) => {
            try {
                const id = req.params.id;
                if (!ObjectId.isValid(id)) {
                    return res.status(400).json({ message: 'Invalid job ID' });
                }
                const filter = { _id: new ObjectId(id) };
                if (!['recruiter', 'admin'].includes(req.user?.role)) filter.status = 'active';
                const result = await jobCollection.findOne(filter);
                if (!result) {
                    return res.status(404).json({ message: 'Job not found' });
                }
                if (req.user?.role === 'recruiter' && result.recruiterId !== req.userId) {
                    return res.status(404).json({ message: 'Job not found' });
                }
                res.json(result);
            } catch (err) {
                res.status(500).json({ message: 'Failed to fetch job' });
            }
        })

        app.post('/api/jobs', verifyToken, recruiterVerify, async (req, res) => {
            try {
                const { title, companyId, category, type, location, isRemote, salaryMin, salaryMax, currency, deadline, responsibilities, requirements, benefits } = req.body;
                if (!title || !companyId || !category || !type || !responsibilities || !requirements) {
                    return res.status(400).json({ message: 'Missing required fields: title, companyId, category, type, responsibilities, requirements' });
                }
                if (!ObjectId.isValid(companyId)) {
                    return res.status(400).json({ message: 'Invalid company ID' });
                }
                const company = await companyCollection.findOne({
                    _id: new ObjectId(companyId),
                    recruiterId: req.userId,
                    status: 'approved'
                });
                if (!company) {
                    return res.status(403).json({ message: 'An approved company profile is required to post jobs' });
                }
                const newJob = {
                    title, companyId, companyName: company.name, category, type,
                    location: location || '', isRemote: isRemote || false,
                    salaryMin: salaryMin || '0', salaryMax: salaryMax || '0',
                    currency: currency || 'USD', deadline: deadline || '',
                    responsibilities, requirements, benefits: benefits || '',
                    companyLogo: company.logo || '',
                    status: 'active',
                    recruiterId: req.userId,
                    CreatedAt: new Date()
                }
                const result = await jobCollection.insertOne(newJob);
                res.status(201).json(result);
            } catch (err) {
                res.status(500).json({ message: 'Failed to create job' });
            }
        })

        app.patch('/api/jobs/:id', verifyToken, recruiterVerify, async (req, res) => {
            try {
                const id = req.params.id;
                if (!ObjectId.isValid(id)) {
                    return res.status(400).json({ message: 'Invalid job ID' });
                }
                const existingJob = await jobCollection.findOne({ _id: new ObjectId(id), recruiterId: req.userId });
                if (!existingJob) return res.status(404).json({ message: 'Job not found' });
                const allowedFields = ['title', 'salaryMin', 'salaryMax', 'deadline', 'responsibilities', 'requirements', 'benefits', 'location', 'isRemote', 'category', 'type', 'currency', 'status'];
                const updateData = Object.fromEntries(Object.entries(req.body).filter(([key]) => allowedFields.includes(key)));
                if (updateData.status && !['active', 'paused', 'closed'].includes(updateData.status)) {
                    return res.status(400).json({ message: 'Invalid job status' });
                }
                const result = await jobCollection.updateOne(
                    { _id: new ObjectId(id), recruiterId: req.userId },
                    { $set: { ...updateData, UpdatedAt: new Date() } }
                );
                if (result.matchedCount === 0) {
                    return res.status(404).json({ message: 'Job not found' });
                }
                res.json(result);
            } catch (err) {
                res.status(500).json({ message: 'Failed to update job' });
            }
        })

        app.delete('/api/jobs/:id', verifyToken, recruiterVerify, async (req, res) => {
            try {
                const id = req.params.id;
                if (!ObjectId.isValid(id)) {
                    return res.status(400).json({ message: 'Invalid job ID' });
                }
                const result = await jobCollection.deleteOne({ _id: new ObjectId(id), recruiterId: req.userId });
                if (result.deletedCount === 0) {
                    return res.status(404).json({ message: 'Job not found' });
                }
                res.json({ message: 'Job deleted successfully' });
            } catch (err) {
                res.status(500).json({ message: 'Failed to delete job' });
            }
        })

        // Applications
        app.get('/api/applications', verifyToken, async (req, res) => {
            try {
                const query = {};
                if (req.user.role === 'seeker') {
                    if (req.query.applicantId && req.query.applicantId !== req.userId) {
                        return res.status(403).json({ message: 'Forbidden access' });
                    }
                    query.applicantId = req.userId;
                } else if (req.user.role === 'recruiter') {
                    if (req.query.applicantId) return res.status(403).json({ message: 'Forbidden access' });
                    const ownedJobs = await jobCollection.find({ recruiterId: req.userId }, { projection: { _id: 1 } }).toArray();
                    const ownedJobIds = ownedJobs.map((job) => job._id.toString());
                    if (req.query.jobId && !ownedJobIds.includes(req.query.jobId)) {
                        return res.status(403).json({ message: 'Forbidden access' });
                    }
                    query.jobId = req.query.jobId || { $in: ownedJobIds };
                } else if (req.user.role !== 'admin') {
                    return res.status(403).json({ message: 'Forbidden access' });
                }
                if (req.query.jobId && req.user.role !== 'recruiter') query.jobId = req.query.jobId;
                const result = await applicationsCollection.find(query).toArray();
                res.json(result);
            } catch (err) {
                res.status(500).json({ message: 'Failed to fetch applications' });
            }
        })

        app.post("/api/applications", verifyToken, seekerVerify, async (req, res) => {
            try {
                const { jobId, resumeLink, additionalNotes } = req.body;
                if (!jobId || !ObjectId.isValid(jobId) || !resumeLink) {
                    return res.status(400).json({ message: 'A valid jobId and resumeLink are required' });
                }
                const job = await jobCollection.findOne({ _id: new ObjectId(jobId), status: 'active' });
                if (!job) return res.status(404).json({ message: 'Job not found' });
                const applicantId = req.userId;

                // Check if already applied
                const existing = await applicationsCollection.findOne({ jobId, applicantId });
                if (existing) {
                    return res.status(409).json({ message: 'You have already applied for this job' });
                }

                // Check plan limit
                const user = await usersCollection.findOne({ _id: applicantId });
                const planId = user?.plan || 'seeker_free';
                const plan = await plansCollection.findOne({ id: planId });
                const maxApps = plan?.MaxApplications || 3;
                const appCount = await applicationsCollection.countDocuments({ applicantId });
                if (appCount >= maxApps) {
                    return res.status(403).json({ message: 'Application limit reached for your plan. Please upgrade.' });
                }

                const newApplication = {
                    jobId,
                    jobTitle: job.title,
                    companyName: job.companyName,
                    applicantId,
                    applicantName: req.user.name,
                    applicantEmail: req.user.email,
                    resumeLink,
                    additionalNotes: additionalNotes || '',
                    status: 'applied',
                    CreatedAt: new Date()
                }
                const result = await applicationsCollection.insertOne(newApplication);
                res.status(201).json(result);
            } catch (err) {
                res.status(500).json({ message: 'Failed to submit application' });
            }
        })

        app.patch('/api/applications/:id', verifyToken, async (req, res) => {
            try {
                const id = req.params.id;
                if (!ObjectId.isValid(id)) {
                    return res.status(400).json({ message: 'Invalid application ID' });
                }
                const { status, recruiterNotes } = req.body;
                const validStatuses = ['applied', 'reviewed', 'shortlisted', 'rejected', 'accepted'];
                if (status && !validStatuses.includes(status)) {
                    return res.status(400).json({ message: 'Invalid status' });
                }
                const updateDoc = {};
                if (status) updateDoc.status = status;
                if (recruiterNotes !== undefined) updateDoc.recruiterNotes = recruiterNotes;
                const application = await applicationsCollection.findOne({ _id: new ObjectId(id) });
                if (!application) return res.status(404).json({ message: 'Application not found' });
                if (req.user.role === 'recruiter') {
                    const ownedJob = ObjectId.isValid(application.jobId)
                        ? await jobCollection.findOne({ _id: new ObjectId(application.jobId), recruiterId: req.userId })
                        : null;
                    if (!ownedJob) return res.status(403).json({ message: 'Forbidden access' });
                } else if (req.user.role !== 'admin') {
                    return res.status(403).json({ message: 'Forbidden access' });
                }
                const result = await applicationsCollection.updateOne(
                    { _id: new ObjectId(id) },
                    { $set: { ...updateDoc, UpdatedAt: new Date() } }
                );
                if (result.matchedCount === 0) {
                    return res.status(404).json({ message: 'Application not found' });
                }
                res.json(result);
            } catch (err) {
                res.status(500).json({ message: 'Failed to update application' });
            }
        })

        // Plans
        app.get('/api/plans', async (req, res) => {
            try {
                const query = {};
                if (req.query.plan_id) query.id = req.query.plan_id;
                const plan = await plansCollection.findOne(query);
                res.json(plan || {});
            } catch (err) {
                res.status(500).json({ message: 'Failed to fetch plan' });
            }
        })

        // Subscriptions
        app.post('/api/subscriptions', (req, res) => {
            res.status(410).json({ message: 'Subscriptions are updated only by verified Stripe webhooks' });
        });

        // Image upload endpoint (server-side imgbb proxy)
        app.post('/api/upload', verifyToken, async (req, res) => {
            try {
                const { image } = req.body;
                if (!image) {
                    return res.status(400).json({ message: 'No image data provided' });
                }
                const imgbbKey = process.env.IMGBB_API_KEY;
                if (!imgbbKey) {
                    return res.status(500).json({ message: 'Image upload not configured' });
                }
                const formData = new URLSearchParams();
                formData.append('image', image);
                formData.append('key', imgbbKey);
                const response = await fetch('https://api.imgbb.com/1/upload', {
                    method: 'POST',
                    body: formData
                });
                const data = await response.json();
                if (data.success) {
                    res.json({ url: data.data.url });
                } else {
                    res.status(400).json({ message: 'Upload failed' });
                }
            } catch (err) {
                res.status(500).json({ message: 'Upload failed' });
            }
        })

    } catch (err) {
        console.error('Failed to connect to database:', err.message);
        throw err;
    }
}
databaseReady = run();
databaseReady.catch(console.dir);

app.use((err, req, res, next) => {
    console.error('Unhandled error:', err.message);
    res.status(500).json({ message: 'Internal server error' });
});

app.listen(port, () => {
    console.log(`HireLoop API running on port ${port}`);
});

module.exports = app;
