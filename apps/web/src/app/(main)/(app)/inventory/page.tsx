import { redirect } from 'next/navigation';

/** `/inventory` opens Products (spec sprint4 §1). */
export default function InventoryPage() {
  redirect('/inventory/products');
}
