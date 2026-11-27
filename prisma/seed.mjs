import { randomBytes, scryptSync } from "node:crypto";
import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const password = process.env.DEMO_LOGIN_PASSWORD || "Demo@123";
const accounts = [
  { email: "demo@pghub.com", role: "user" },
  { email: "demo-owner@pghub.com", role: "owner" },
  { email: "demo-admin@pghub.com", role: "admin" },
];
const demoOwners = [
  { id: "10000000-0000-4000-8000-000000000001", email: "owner1@pghub.com" },
  { id: "10000000-0000-4000-8000-000000000002", email: "owner2@pghub.com" },
  { id: "10000000-0000-4000-8000-000000000003", email: "owner3@pghub.com" },
];
const demoListings = [
  {
    id: "20000000-0000-4000-8000-000000000001",
    owner: 0,
    title: "St. John's Executive Stay",
    location: "T. Nagar, Chennai, Tamil Nadu",
    roomType: "Single Room",
    price: 9500,
    rules: "No loud music after 10 PM. Visitors allowed till 8 PM.",
    images: [
      "https://images.unsplash.com/photo-1555854877-bab0e564b8d5?auto=format&fit=crop&w=900&q=80",
      "https://images.unsplash.com/photo-1595526114035-0d45ed16cfbf?auto=format&fit=crop&w=900&q=80",
    ],
    rating: 5,
    reviews: "Extremely hygienic environment and great community!",
    facilities: [
      "High-speed Wi-Fi",
      "3-Time Meals",
      "Air Conditioned",
      "Housekeeping",
    ],
    featured: true,
  },
  {
    id: "20000000-0000-4000-8000-000000000002",
    owner: 1,
    title: "Urban Nest Luxury PG",
    location: "Saravanampatti, Coimbatore, Tamil Nadu",
    roomType: "Shared Room",
    price: 8000,
    rules: "Main gate closes at 10:30 PM sharp.",
    images: [
      "https://images.unsplash.com/photo-1595526114035-0d45ed16cfbf?auto=format&fit=crop&w=900&q=80",
      "https://images.unsplash.com/photo-1522771739844-6a9f6d5f14af?auto=format&fit=crop&w=900&q=80",
    ],
    rating: 4,
    reviews: "Quiet place for working professionals.",
    facilities: ["Biometric Access", "High-speed Wi-Fi", "Washing Machines"],
    featured: false,
  },
];

function hashPassword(value) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(value, salt, 64).toString("hex")}`;
}

for (const account of accounts) {
  await prisma.demoAccount.upsert({
    where: { email: account.email },
    update: {
      role: account.role,
      passwordHash: hashPassword(password),
      active: true,
    },
    create: { ...account, passwordHash: hashPassword(password) },
  });
}

for (const owner of demoOwners) {
  await prisma.profile.upsert({
    where: { id: owner.id },
    update: { email: owner.email, role: "owner", ownerApprovedAt: new Date() },
    create: { ...owner, role: "owner", ownerApprovedAt: new Date() },
  });
}

for (const [index, listing] of demoListings.entries()) {
  const {
    images,
    owner,
    rating,
    reviews,
    facilities,
    featured,
    ...listingFields
  } = listing;
  await prisma.listing.upsert({
    where: { id: listing.id },
    update: {
      ...listingFields,
      ownerId: demoOwners[owner].id,
      status: "published",
      publishedAt: new Date(),
      attributes: {
        rating,
        reviews,
        facilities,
        featured,
        listingDurationMonths: 6,
      },
    },
    create: {
      ...listingFields,
      ownerId: demoOwners[owner].id,
      status: "published",
      publishedAt: new Date(),
      attributes: {
        rating,
        reviews,
        facilities,
        featured,
        listingDurationMonths: 6,
      },
    },
  });
  await prisma.listingImage.deleteMany({ where: { listingId: listing.id } });
  await prisma.listingImage.createMany({
    data: images.map((url, position) => ({
      id: `30000000-0000-4000-8000-${String((index + 1) * 10 + position + 1).padStart(12, "0")}`,
      listingId: listing.id,
      url,
      altText: listing.title,
      position,
    })),
  });
}

console.log(
  `Seeded ${accounts.length} demo accounts and ${demoListings.length} demo listings.`,
);
await prisma.$disconnect();
