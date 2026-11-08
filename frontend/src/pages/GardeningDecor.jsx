import CategorySections from "./CategorySections";

function GardeningDecor({ onCartUpdate, searchQuery = "" }) {
  return (
    <CategorySections
      selectedCategory="gardening-decor"
      onCartUpdate={onCartUpdate}
      searchQuery={searchQuery}
    />
  );
}

export default GardeningDecor;